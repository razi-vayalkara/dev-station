CREATE TABLE "RunProfile" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "projectId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "nameKey" TEXT NOT NULL,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "configuration" JSONB NOT NULL,
  CONSTRAINT "RunProfile_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "RunProfile_projectId_nameKey_key" ON "RunProfile"("projectId", "nameKey");
