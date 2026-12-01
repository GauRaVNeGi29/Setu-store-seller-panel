-- CreateEnum
CREATE TYPE "MatchMethod" AS ENUM ('sku', 'barcode', 'fuzzy', 'manual');

-- CreateEnum
CREATE TYPE "MappingStatus" AS ENUM ('proposed', 'approved', 'rejected');

-- CreateTable
CREATE TABLE "VariantMapping" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorVariantId" BIGINT NOT NULL,
    "vendorInventoryItemId" BIGINT NOT NULL,
    "vendorSku" TEXT,
    "vendorBarcode" TEXT,
    "vendorTitle" TEXT NOT NULL,
    "setuVariantId" BIGINT NOT NULL,
    "setuInventoryItemId" BIGINT NOT NULL,
    "setuSku" TEXT,
    "setuTitle" TEXT NOT NULL,
    "matchMethod" "MatchMethod" NOT NULL,
    "confidence" INTEGER NOT NULL,
    "status" "MappingStatus" NOT NULL DEFAULT 'proposed',
    "decidedBy" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VariantMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MatchRun" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "vendorVariants" INTEGER NOT NULL,
    "setuVariants" INTEGER NOT NULL,
    "newSku" INTEGER NOT NULL,
    "newBarcode" INTEGER NOT NULL,
    "newFuzzy" INTEGER NOT NULL,
    "unmapped" JSONB NOT NULL,

    CONSTRAINT "MatchRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VariantMapping_vendorId_status_idx" ON "VariantMapping"("vendorId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "VariantMapping_shop_vendorVariantId_key" ON "VariantMapping"("shop", "vendorVariantId");

-- CreateIndex
CREATE UNIQUE INDEX "VariantMapping_shop_setuVariantId_key" ON "VariantMapping"("shop", "setuVariantId");

-- CreateIndex
CREATE INDEX "MatchRun_vendorId_at_idx" ON "MatchRun"("vendorId", "at");

-- AddForeignKey
ALTER TABLE "VariantMapping" ADD CONSTRAINT "VariantMapping_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MatchRun" ADD CONSTRAINT "MatchRun_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;
