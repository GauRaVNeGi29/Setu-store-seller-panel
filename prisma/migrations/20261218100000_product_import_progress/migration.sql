-- CSV import: keep the file's header row and notes with the job, and count progress while it is checked.
-- Additive only.
ALTER TABLE "ProductImportJob"
  ADD COLUMN "headers" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "notes" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "checked" INTEGER NOT NULL DEFAULT 0;
