-- An incident that has not been classified yet has an *unknown* escalation need, not "NOT_REQUIRED".
-- A new enum value must be committed before it can be used, so the default and backfill are in the next migration.
ALTER TYPE "EscalationStatus" ADD VALUE IF NOT EXISTS 'AWAITING_CLASSIFICATION' BEFORE 'NOT_REQUIRED';
