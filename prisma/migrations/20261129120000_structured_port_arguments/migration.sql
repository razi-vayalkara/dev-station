BEGIN;

ALTER TABLE "Service"
    DROP CONSTRAINT "Service_port_configuration",
    ADD COLUMN "portArguments" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

UPDATE "Service"
SET "portArguments" = ARRAY["portArgument"]
WHERE "portArgument" IS NOT NULL;

ALTER TABLE "Service"
    DROP COLUMN "portArgument",
    ADD CONSTRAINT "Service_port_configuration" CHECK (
        (
            "portStrategy" = 'MONITOR_ONLY'
            AND "portEnvironmentVariable" IS NULL
            AND cardinality("portArguments") = 0
        )
        OR (
            "portStrategy" = 'ENVIRONMENT_VARIABLE'
            AND "configuredPort" IS NOT NULL
            AND "portEnvironmentVariable" IS NOT NULL
            AND "portEnvironmentVariable" ~ '^[A-Za-z_][A-Za-z0-9_]*$'
            AND cardinality("portArguments") = 0
        )
        OR (
            "portStrategy" = 'COMMAND_ARGUMENT'
            AND "configuredPort" IS NOT NULL
            AND "portEnvironmentVariable" IS NULL
            AND cardinality("portArguments") > 0
        )
    );

COMMIT;
