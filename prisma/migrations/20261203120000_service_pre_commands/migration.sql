CREATE TABLE "ServicePreCommand" (
    "id" UUID NOT NULL,
    "serviceId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "executable" TEXT NOT NULL,
    "arguments" TEXT[] DEFAULT ARRAY[]::TEXT[],
    CONSTRAINT "ServicePreCommand_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ServicePreCommand_position_check" CHECK ("position" >= 0 AND "position" < 12)
);

CREATE UNIQUE INDEX "ServicePreCommand_serviceId_position_key" ON "ServicePreCommand"("serviceId", "position");

ALTER TABLE "ServicePreCommand" ADD CONSTRAINT "ServicePreCommand_serviceId_fkey"
FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE;
