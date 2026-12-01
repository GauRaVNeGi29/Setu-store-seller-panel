-- AlterTable
ALTER TABLE "VendorSyncApp" ALTER COLUMN "safetyBuffer" SET DEFAULT 0;

-- Owner's decision (1 Dec 2026): no buffer — copy the vendor's exact count.
-- Rows created under the old default move to 0 too.
UPDATE "VendorSyncApp" SET "safetyBuffer" = 0 WHERE "safetyBuffer" = 1;
