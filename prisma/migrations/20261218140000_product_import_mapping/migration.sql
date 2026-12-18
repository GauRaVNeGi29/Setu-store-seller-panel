-- Column matching for product imports. Additive.
--  * an upload can wait for the vendor to match its columns ("mapping")
--  * the uploaded file is kept until the import starts, so the matching can be changed
--  * a vendor can save a matching and use it again
ALTER TYPE "ImportJobState" ADD VALUE IF NOT EXISTS 'mapping' BEFORE 'checking';
ALTER TABLE "ProductImportJob" ADD COLUMN "mapping" JSONB;

CREATE TABLE "ProductImportUpload" (
    "jobId" TEXT NOT NULL,
    "bytes" BYTEA NOT NULL,
    "headers" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sample" JSONB NOT NULL,
    "rows" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductImportUpload_pkey" PRIMARY KEY ("jobId")
);
ALTER TABLE "ProductImportUpload" ADD CONSTRAINT "ProductImportUpload_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ProductImportJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "ProductImportPreset" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "columns" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "ProductImportPreset_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "ProductImportPreset_shop_vendorId_name_key" ON "ProductImportPreset"("shop", "vendorId", "name");
ALTER TABLE "ProductImportPreset" ADD CONSTRAINT "ProductImportPreset_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
