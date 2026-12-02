-- Add environment storage without dropping legacy port data. The legacy columns
-- continue to support configured-port preflight until the transition is verified.
CREATE TYPE "ServiceEnvironment" AS ENUM ('DEVELOPMENT', 'TESTING');

ALTER TABLE "Service"
  ADD COLUMN "developmentRevision" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "testingRevision" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "ServiceEnvironmentVariable" (
  "id" UUID NOT NULL,
  "serviceId" UUID NOT NULL,
  "environment" "ServiceEnvironment" NOT NULL,
  "key" VARCHAR(120) NOT NULL,
  "normalizedKey" VARCHAR(120) NOT NULL,
  "encryptedValue" VARCHAR(12000) NOT NULL,
  "locked" BOOLEAN NOT NULL DEFAULT false,
  "sensitive" BOOLEAN NOT NULL DEFAULT false,
  "position" INTEGER NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "ServiceEnvironmentVariable_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "ServiceEnvironmentVariable_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ServiceEnvironmentVariable_key_check" CHECK ("key" ~ '^[A-Za-z_][A-Za-z0-9_]*$' AND "normalizedKey" = upper("key")),
  CONSTRAINT "ServiceEnvironmentVariable_position_check" CHECK ("position" >= 0)
);

CREATE UNIQUE INDEX "ServiceEnvironmentVariable_serviceId_environment_normalizedKey_key"
  ON "ServiceEnvironmentVariable"("serviceId", "environment", "normalizedKey");
CREATE INDEX "ServiceEnvironmentVariable_serviceId_environment_position_idx"
  ON "ServiceEnvironmentVariable"("serviceId", "environment", "position");
