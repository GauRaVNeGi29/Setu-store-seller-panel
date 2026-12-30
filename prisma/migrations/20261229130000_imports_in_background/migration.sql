-- Imports read their file in a program of their own, one file at a time, and carry on by themselves after a restart.
ALTER TYPE "ImportJobState" ADD VALUE IF NOT EXISTS 'receiving';
ALTER TYPE "ImportJobState" ADD VALUE IF NOT EXISTS 'reading';

ALTER TABLE "ProductImportJob"
  ADD COLUMN "readingSince" TIMESTAMP(3),
  ADD COLUMN "readTries" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "leaseOwner" TEXT,
  ADD COLUMN "leaseUntil" TIMESTAMP(3);

-- An uploaded file is kept in pieces, written as they arrive. Files that are kept already stay where they are.
ALTER TABLE "ProductImportUpload" ALTER COLUMN "bytes" DROP NOT NULL;

CREATE TABLE "ProductImportPart" (
    "jobId" TEXT NOT NULL,
    "n" INTEGER NOT NULL,
    "bytes" BYTEA NOT NULL,

    CONSTRAINT "ProductImportPart_pkey" PRIMARY KEY ("jobId","n")
);
ALTER TABLE "ProductImportPart" ADD CONSTRAINT "ProductImportPart_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ProductImportUpload"("jobId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Stock notices from the vendors' stores are answered first and worked on afterwards.
ALTER TABLE "SyncWebhookEvent"
  ADD COLUMN "itemId" BIGINT,
  ADD COLUMN "pending" BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX "SyncWebhookEvent_pending_receivedAt_idx" ON "SyncWebhookEvent"("pending", "receivedAt");
