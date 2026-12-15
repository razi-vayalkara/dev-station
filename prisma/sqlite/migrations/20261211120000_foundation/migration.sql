-- Foundation schema for disposable SQLite fixtures only.
CREATE TABLE "Project" (
  "id" TEXT NOT NULL PRIMARY KEY CHECK (id GLOB '????????-????-????-????-????????????' AND length(replace(id, '-', '')) = 32 AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  "name" TEXT NOT NULL CHECK (length(name) <= 120 AND length(trim(name, char(9,10,11,12,13,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) > 0),
  "description" TEXT,
  "rootPath" TEXT NOT NULL CHECK (length(trim(rootPath, char(9,10,11,12,13,32))) > 0),
  "normalizedRootPath" TEXT NOT NULL CHECK (length(trim(normalizedRootPath, char(9,10,11,12,13,32))) > 0),
  "createdAt" DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "updatedAt" DATETIME NOT NULL
);

CREATE TABLE "Service" (
  "id" TEXT NOT NULL PRIMARY KEY CHECK (id GLOB '????????-????-????-????-????????????' AND length(replace(id, '-', '')) = 32 AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  "projectId" TEXT NOT NULL,
  "name" TEXT NOT NULL CHECK (length(name) <= 120 AND length(trim(name, char(9,10,11,12,13,32))) > 0),
  "category" TEXT NOT NULL CHECK (category IN ('FRONTEND','BACKEND','WORKER','DATABASE','CUSTOM')),
  "workingDirectory" TEXT NOT NULL CHECK (length(trim(workingDirectory, char(9,10,11,12,13,32))) > 0),
  "executable" TEXT NOT NULL CHECK (length(trim(executable, char(9,10,11,12,13,32))) > 0),
  "arguments" JSONB NOT NULL DEFAULT '[]' CHECK (json_valid(arguments, 9) AND json_type(arguments) = 'array'),
  "configuredPort" INTEGER CHECK (configuredPort IS NULL OR (typeof(configuredPort) = 'integer' AND configuredPort BETWEEN 1 AND 65535)),
  "portStrategy" TEXT NOT NULL DEFAULT 'MONITOR_ONLY',
  "portEnvironmentVariable" TEXT CHECK (length(portEnvironmentVariable) <= 120),
  "portArguments" JSONB NOT NULL DEFAULT '[]' CHECK (json_valid(portArguments, 9) AND json_type(portArguments) = 'array'),
  "developmentRevision" INTEGER NOT NULL DEFAULT 0,
  "testingRevision" INTEGER NOT NULL DEFAULT 0,
  "createdAt" DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "Service_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "Service_port_configuration" CHECK (
    (portStrategy = 'MONITOR_ONLY' AND portEnvironmentVariable IS NULL AND json_array_length(portArguments) = 0)
    OR (portStrategy = 'ENVIRONMENT_VARIABLE' AND configuredPort IS NOT NULL AND portEnvironmentVariable IS NOT NULL
      AND substr(portEnvironmentVariable, 1, 1) GLOB '[A-Za-z_]' AND portEnvironmentVariable NOT GLOB '*[^A-Za-z0-9_]*'
      AND json_array_length(portArguments) = 0)
    OR (portStrategy = 'COMMAND_ARGUMENT' AND configuredPort IS NOT NULL AND portEnvironmentVariable IS NULL
      AND json_array_length(portArguments) > 0)
  )
);

CREATE TABLE "ServicePreCommand" (
  "id" TEXT NOT NULL PRIMARY KEY CHECK (id GLOB '????????-????-????-????-????????????' AND length(replace(id, '-', '')) = 32 AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  "serviceId" TEXT NOT NULL,
  "position" INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position BETWEEN 0 AND 11),
  "executable" TEXT NOT NULL,
  "arguments" JSONB NOT NULL DEFAULT '[]' CHECK (json_valid(arguments, 9) AND json_type(arguments) = 'array'),
  CONSTRAINT "ServicePreCommand_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE TABLE "ServiceEnvironmentVariable" (
  "id" TEXT NOT NULL PRIMARY KEY CHECK (id GLOB '????????-????-????-????-????????????' AND length(replace(id, '-', '')) = 32 AND replace(id, '-', '') NOT GLOB '*[^0-9a-f]*'),
  "serviceId" TEXT NOT NULL,
  "environment" TEXT NOT NULL CHECK (environment IN ('DEVELOPMENT', 'TESTING')),
  "key" TEXT NOT NULL CHECK (length(key) <= 120 AND substr(key, 1, 1) GLOB '[A-Za-z_]' AND key NOT GLOB '*[^A-Za-z0-9_]*'),
  "normalizedKey" TEXT NOT NULL CHECK (normalizedKey = upper(key)),
  "encryptedValue" TEXT NOT NULL CHECK (length(encryptedValue) <= 12000),
  "locked" BOOLEAN NOT NULL DEFAULT false CHECK (locked IN (0, 1)),
  "sensitive" BOOLEAN NOT NULL DEFAULT false CHECK (sensitive IN (0, 1)),
  "position" INTEGER NOT NULL CHECK (typeof(position) = 'integer' AND position >= 0),
  "createdAt" DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "ServiceEnvironmentVariable_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "Project_normalizedRootPath_key" ON "Project"("normalizedRootPath");
CREATE UNIQUE INDEX "Service_projectId_name_key" ON "Service"("projectId", "name");
CREATE INDEX "Service_projectId_category_idx" ON "Service"("projectId", "category");
CREATE UNIQUE INDEX "ServicePreCommand_serviceId_position_key" ON "ServicePreCommand"("serviceId", "position");
CREATE UNIQUE INDEX "ServiceEnvironmentVariable_serviceId_environment_normalizedKey_key" ON "ServiceEnvironmentVariable"("serviceId", "environment", "normalizedKey");
CREATE INDEX "ServiceEnvironmentVariable_serviceId_environment_position_idx" ON "ServiceEnvironmentVariable"("serviceId", "environment", "position");

-- SQLite's JSON type checks the container. Enforce the string element contract
-- on direct SQL writes as well as on writes validated by the application.
CREATE TRIGGER "Service_arguments_insert" BEFORE INSERT ON "Service"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."arguments") WHERE type <> 'text')
  OR EXISTS (SELECT 1 FROM json_each(NEW."portArguments") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT, 'Service arguments must be strings'); END;

CREATE TRIGGER "Service_arguments_update" BEFORE UPDATE OF "arguments", "portArguments" ON "Service"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."arguments") WHERE type <> 'text')
  OR EXISTS (SELECT 1 FROM json_each(NEW."portArguments") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT, 'Service arguments must be strings'); END;

CREATE TRIGGER "ServicePreCommand_arguments_insert" BEFORE INSERT ON "ServicePreCommand"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."arguments") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT, 'Pre-command arguments must be strings'); END;

CREATE TRIGGER "ServicePreCommand_arguments_update" BEFORE UPDATE OF "arguments" ON "ServicePreCommand"
WHEN EXISTS (SELECT 1 FROM json_each(NEW."arguments") WHERE type <> 'text')
BEGIN SELECT RAISE(ABORT, 'Pre-command arguments must be strings'); END;
