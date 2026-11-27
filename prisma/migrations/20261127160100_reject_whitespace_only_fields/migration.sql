BEGIN;

ALTER TABLE "Project"
    DROP CONSTRAINT "Project_name_not_blank",
    DROP CONSTRAINT "Project_root_paths_not_blank",
    ADD CONSTRAINT "Project_name_not_blank" CHECK ("name" ~ '[^[:space:]]'),
    ADD CONSTRAINT "Project_root_paths_not_blank" CHECK (
        "rootPath" ~ '[^[:space:]]' AND "normalizedRootPath" ~ '[^[:space:]]'
    );

ALTER TABLE "Service"
    DROP CONSTRAINT "Service_required_text_not_blank",
    DROP CONSTRAINT "Service_port_configuration",
    ADD CONSTRAINT "Service_required_text_not_blank" CHECK (
        "name" ~ '[^[:space:]]'
        AND "workingDirectory" ~ '[^[:space:]]'
        AND "executable" ~ '[^[:space:]]'
    ),
    ADD CONSTRAINT "Service_port_configuration" CHECK (
        (
            "portStrategy" = 'MONITOR_ONLY'
            AND "portEnvironmentVariable" IS NULL
            AND "portArgument" IS NULL
        )
        OR (
            "portStrategy" = 'ENVIRONMENT_VARIABLE'
            AND "configuredPort" IS NOT NULL
            AND "portEnvironmentVariable" IS NOT NULL
            AND "portEnvironmentVariable" ~ '[^[:space:]]'
            AND "portArgument" IS NULL
        )
        OR (
            "portStrategy" = 'COMMAND_ARGUMENT'
            AND "configuredPort" IS NOT NULL
            AND "portEnvironmentVariable" IS NULL
            AND "portArgument" IS NOT NULL
            AND "portArgument" ~ '[^[:space:]]'
        )
    );

COMMIT;
