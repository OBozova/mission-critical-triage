-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "ReporterRole" AS ENUM ('NURSE', 'PHYSICIAN', 'PARAMEDIC', 'OPERATOR', 'OTHER');

-- CreateEnum
CREATE TYPE "IncidentStatus" AS ENUM ('PENDING_CLASSIFICATION', 'CLASSIFIED', 'CLASSIFICATION_FAILED');

-- CreateEnum
CREATE TYPE "Urgency" AS ENUM ('URGENT', 'NORMAL', 'LOW');

-- CreateEnum
CREATE TYPE "EscalationStatus" AS ENUM ('NOT_REQUIRED', 'PENDING', 'SENT', 'FAILED');

-- CreateTable
CREATE TABLE "incidents" (
    "id" UUID NOT NULL,
    "reporter_id" TEXT NOT NULL,
    "reporter_name" TEXT NOT NULL,
    "reporter_role" "ReporterRole" NOT NULL,
    "department" TEXT NOT NULL,
    "location" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "occurred_at" TIMESTAMP(3),
    "status" "IncidentStatus" NOT NULL DEFAULT 'PENDING_CLASSIFICATION',
    "urgency" "Urgency",
    "escalation_status" "EscalationStatus" NOT NULL DEFAULT 'NOT_REQUIRED',
    "idempotency_key" TEXT,
    "classified_at" TIMESTAMP(3),
    "escalated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "incidents_idempotency_key_key" ON "incidents"("idempotency_key");

-- CreateIndex
CREATE INDEX "incidents_created_at_idx" ON "incidents"("created_at");

-- CreateIndex
CREATE INDEX "incidents_status_updated_at_idx" ON "incidents"("status", "updated_at");

-- CreateIndex
CREATE INDEX "incidents_escalation_status_updated_at_idx" ON "incidents"("escalation_status", "updated_at");

-- CreateIndex
CREATE INDEX "incidents_urgency_idx" ON "incidents"("urgency");

-- CreateIndex
CREATE INDEX "incidents_department_idx" ON "incidents"("department");

