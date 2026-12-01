-- CreateEnum
CREATE TYPE "SyncRunMode" AS ENUM ('dry', 'live');

-- AlterTable
ALTER TABLE "VendorSyncApp" ADD COLUMN     "dryRun" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "safetyBuffer" INTEGER NOT NULL DEFAULT 1;

-- CreateTable
CREATE TABLE "SyncRun" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "mode" "SyncRunMode" NOT NULL,
    "trigger" TEXT NOT NULL,
    "variantsChecked" INTEGER NOT NULL DEFAULT 0,
    "changes" INTEGER NOT NULL DEFAULT 0,
    "missing" INTEGER NOT NULL DEFAULT 0,
    "capTriggered" BOOLEAN NOT NULL DEFAULT false,
    "error" TEXT,

    CONSTRAINT "SyncRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncChange" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "sku" TEXT,
    "setuInventoryItemId" BIGINT NOT NULL,
    "oldQty" INTEGER NOT NULL,
    "newQty" INTEGER NOT NULL,
    "applied" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "SyncChange_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SyncRun_vendorId_at_idx" ON "SyncRun"("vendorId", "at");

-- CreateIndex
CREATE INDEX "SyncRun_shop_at_idx" ON "SyncRun"("shop", "at");

-- CreateIndex
CREATE INDEX "SyncChange_runId_idx" ON "SyncChange"("runId");

-- AddForeignKey
ALTER TABLE "SyncRun" ADD CONSTRAINT "SyncRun_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SyncChange" ADD CONSTRAINT "SyncChange_runId_fkey" FOREIGN KEY ("runId") REFERENCES "SyncRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
