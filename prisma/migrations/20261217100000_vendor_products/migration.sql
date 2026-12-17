-- CreateEnum
CREATE TYPE "ProductMarketStatus" AS ENUM ('active', 'draft', 'archived', 'unlisted', 'requires_approval', 'disapproved');

-- CreateEnum
CREATE TYPE "ProductSyncState" AS ENUM ('in_step', 'writing', 'failed', 'out_of_step');

-- CreateEnum
CREATE TYPE "ProductSource" AS ENUM ('panel', 'csv', 'shopify');

-- CreateEnum
CREATE TYPE "SubmissionKind" AS ENUM ('new', 'edit', 'resubmission', 'status_request');

-- CreateEnum
CREATE TYPE "SubmissionDecision" AS ENUM ('waiting', 'approved', 'disapproved', 'withdrawn');

-- CreateEnum
CREATE TYPE "ImportJobState" AS ENUM ('checking', 'ready', 'running', 'done', 'stopped');

-- CreateEnum
CREATE TYPE "ImportRowState" AS ENUM ('valid', 'invalid', 'waiting', 'created', 'updated', 'unchanged', 'failed');

-- AlterTable
ALTER TABLE "PortalSetting" ADD COLUMN     "productTypes" TEXT[] DEFAULT ARRAY[]::TEXT[];

-- CreateTable
CREATE TABLE "MarketplaceProduct" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "shopifyProductId" BIGINT,
    "status" "ProductMarketStatus" NOT NULL,
    "shopifyStatus" TEXT,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "title" TEXT NOT NULL,
    "handle" TEXT,
    "imageUrl" TEXT,
    "productType" TEXT,
    "skus" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "priceMin" DECIMAL(14,2),
    "priceMax" DECIMAL(14,2),
    "inventoryTotal" INTEGER,
    "variantCount" INTEGER NOT NULL DEFAULT 0,
    "searchText" TEXT NOT NULL DEFAULT '',
    "shopifyUpdatedAt" TIMESTAMP(3),
    "everApproved" BOOLEAN NOT NULL DEFAULT false,
    "approvedFingerprint" TEXT,
    "approvedCopy" JSONB,
    "approvedAt" TIMESTAMP(3),
    "approvedBy" TEXT,
    "syncState" "ProductSyncState" NOT NULL DEFAULT 'in_step',
    "syncError" TEXT,
    "pendingChange" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "source" "ProductSource" NOT NULL DEFAULT 'panel',
    "deletedAt" TIMESTAMP(3),
    "deletedBy" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketplaceProduct_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductSubmission" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "kind" "SubmissionKind" NOT NULL,
    "submittedById" TEXT,
    "submittedBy" TEXT NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "changes" JSONB,
    "copy" JSONB,
    "decision" "SubmissionDecision" NOT NULL DEFAULT 'waiting',
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,
    "reason" TEXT,
    "waitingKey" TEXT,

    CONSTRAINT "ProductSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductImportJob" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "uploadedById" TEXT,
    "uploadedBy" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "state" "ImportJobState" NOT NULL DEFAULT 'checking',
    "error" TEXT,
    "total" INTEGER NOT NULL DEFAULT 0,
    "valid" INTEGER NOT NULL DEFAULT 0,
    "invalid" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "unchanged" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProductImportJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ProductImportRow" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "firstLine" INTEGER NOT NULL,
    "handle" TEXT,
    "title" TEXT,
    "content" JSONB NOT NULL,
    "state" "ImportRowState" NOT NULL,
    "messages" JSONB,
    "productId" TEXT,

    CONSTRAINT "ProductImportRow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MarketplaceProduct_shop_vendorId_status_idx" ON "MarketplaceProduct"("shop", "vendorId", "status");

-- CreateIndex
CREATE INDEX "MarketplaceProduct_shop_status_updatedAt_idx" ON "MarketplaceProduct"("shop", "status", "updatedAt");

-- CreateIndex
CREATE UNIQUE INDEX "MarketplaceProduct_shop_shopifyProductId_key" ON "MarketplaceProduct"("shop", "shopifyProductId");

-- CreateIndex
CREATE UNIQUE INDEX "ProductSubmission_waitingKey_key" ON "ProductSubmission"("waitingKey");

-- CreateIndex
CREATE INDEX "ProductSubmission_shop_decision_submittedAt_idx" ON "ProductSubmission"("shop", "decision", "submittedAt");

-- CreateIndex
CREATE UNIQUE INDEX "ProductSubmission_productId_number_key" ON "ProductSubmission"("productId", "number");

-- CreateIndex
CREATE INDEX "ProductImportJob_shop_vendorId_createdAt_idx" ON "ProductImportJob"("shop", "vendorId", "createdAt");

-- CreateIndex
CREATE INDEX "ProductImportRow_jobId_state_idx" ON "ProductImportRow"("jobId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ProductImportRow_jobId_position_key" ON "ProductImportRow"("jobId", "position");

-- AddForeignKey
ALTER TABLE "MarketplaceProduct" ADD CONSTRAINT "MarketplaceProduct_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductSubmission" ADD CONSTRAINT "ProductSubmission_productId_fkey" FOREIGN KEY ("productId") REFERENCES "MarketplaceProduct"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductImportJob" ADD CONSTRAINT "ProductImportJob_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductImportRow" ADD CONSTRAINT "ProductImportRow_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ProductImportJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ProductImportRow" ADD CONSTRAINT "ProductImportRow_productId_fkey" FOREIGN KEY ("productId") REFERENCES "MarketplaceProduct"("id") ON DELETE SET NULL ON UPDATE CASCADE;

