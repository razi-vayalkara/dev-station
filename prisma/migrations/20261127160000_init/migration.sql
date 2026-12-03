-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "ServiceCategory" AS ENUM ('FRONTEND', 'BACKEND', 'WORKER', 'DATABASE', 'CUSTOM');

-- CreateEnum
CREATE TYPE "PortStrategy" AS ENUM ('ENVIRONMENT_VARIABLE', 'COMMAND_ARGUMENT', 'MONITOR_ONLY');

-- CreateTable
CREATE TABLE "Project" (
    "id" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "description" TEXT,
    "rootPath" TEXT NOT NULL,
    "normalizedRootPath" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Project_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Project_name_not_blank" CHECK (btrim("name") <> ''),
    CONSTRAINT "Project_root_paths_not_blank" CHECK (
        btrim("rootPath") <> '' AND btrim("normalizedRootPath") <> ''
    )
);

-- CreateTable
CREATE TABLE "Service" (
    "id" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "category" "ServiceCategory" NOT NULL,
    "workingDirectory" TEXT NOT NULL,
    "executable" TEXT NOT NULL,
    "arguments" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "configuredPort" INTEGER,
    "portStrategy" "PortStrategy" NOT NULL DEFAULT 'MONITOR_ONLY',
    "portEnvironmentVariable" VARCHAR(120),
    "portArgument" VARCHAR(120),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Service_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Service_required_text_not_blank" CHECK (
        btrim("name") <> ''
        AND btrim("workingDirectory") <> ''
        AND btrim("executable") <> ''
    ),
    CONSTRAINT "Service_configured_port_range" CHECK (
        "configuredPort" IS NULL OR "configuredPort" BETWEEN 1 AND 65535
    ),
    CONSTRAINT "Service_port_configuration" CHECK (
        (
            "portStrategy" = 'MONITOR_ONLY'
            AND "portEnvironmentVariable" IS NULL
            AND "portArgument" IS NULL
        )
        OR (
            "portStrategy" = 'ENVIRONMENT_VARIABLE'
            AND "configuredPort" IS NOT NULL
            AND "portEnvironmentVariable" IS NOT NULL
            AND btrim("portEnvironmentVariable") <> ''
            AND "portArgument" IS NULL
        )
        OR (
            "portStrategy" = 'COMMAND_ARGUMENT'
            AND "configuredPort" IS NOT NULL
            AND "portEnvironmentVariable" IS NULL
            AND "portArgument" IS NOT NULL
            AND btrim("portArgument") <> ''
        )
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "Project_normalizedRootPath_key" ON "Project"("normalizedRootPath");

-- CreateIndex
CREATE INDEX "Service_projectId_category_idx" ON "Service"("projectId", "category");

-- CreateIndex
CREATE UNIQUE INDEX "Service_projectId_name_key" ON "Service"("projectId", "name");

-- AddForeignKey
ALTER TABLE "Service" ADD CONSTRAINT "Service_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
