-- AlterTable
ALTER TABLE "incidents" ALTER COLUMN "escalation_status" SET DEFAULT 'AWAITING_CLASSIFICATION';

-- Backfill incidents that are still waiting for a classification
UPDATE "incidents"
SET "escalation_status" = 'AWAITING_CLASSIFICATION'
WHERE "status" = 'PENDING_CLASSIFICATION' AND "escalation_status" = 'NOT_REQUIRED';
