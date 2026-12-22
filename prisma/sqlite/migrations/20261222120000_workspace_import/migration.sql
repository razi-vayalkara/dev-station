CREATE TABLE "WorkspaceImport" (
  "projectId" TEXT NOT NULL PRIMARY KEY,
  "requestId" TEXT NOT NULL,
  "requestDigest" TEXT NOT NULL,
  "revision" TEXT NOT NULL,
  "baseline" JSONB NOT NULL,
  CONSTRAINT "WorkspaceImport_projectId_fkey" FOREIGN KEY ("projectId")
    REFERENCES "Project" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "WorkspaceImport_requestId_key" ON "WorkspaceImport"("requestId");
