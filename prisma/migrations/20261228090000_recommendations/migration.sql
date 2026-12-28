-- Recommendations on the storefront, moved in from the separate app "Setu Store Discovery". Additive: ten new tables, nothing existing is changed.
-- CreateTable
CREATE TABLE "Visitor" (
    "shop" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "clientId" TEXT,
    "customerId" BIGINT,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "eventCount" INTEGER NOT NULL DEFAULT 0,
    "isBot" BOOLEAN NOT NULL DEFAULT false,
    "botReason" TEXT,

    CONSTRAINT "Visitor_pkey" PRIMARY KEY ("shop","id")
);

-- CreateTable
CREATE TABLE "VisitorSession" (
    "shop" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastEventAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "eventCount" INTEGER NOT NULL DEFAULT 0,
    "landingPath" TEXT,
    "referrer" TEXT,
    "utm" JSONB,

    CONSTRAINT "VisitorSession_pkey" PRIMARY KEY ("shop","id")
);

-- CreateTable
CREATE TABLE "VisitorEvent" (
    "shop" TEXT NOT NULL,
    "id" TEXT NOT NULL,
    "visitorId" TEXT NOT NULL,
    "sessionId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "path" TEXT NOT NULL,
    "productId" BIGINT,
    "variantId" BIGINT,
    "collectionId" BIGINT,
    "seller" TEXT,
    "query" TEXT,
    "payload" JSONB NOT NULL,

    CONSTRAINT "VisitorEvent_pkey" PRIMARY KEY ("shop","id")
);

-- CreateTable
CREATE TABLE "CatalogueProduct" (
    "shop" TEXT NOT NULL,
    "id" BIGINT NOT NULL,
    "handle" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "vendor" TEXT NOT NULL,
    "rawType" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "tags" TEXT[],
    "published" BOOLEAN NOT NULL DEFAULT false,
    "available" BOOLEAN NOT NULL DEFAULT false,
    "minPrice" DECIMAL(14,2),
    "currency" TEXT,
    "category" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "shopifyCreatedAt" TIMESTAMP(3) NOT NULL,
    "shopifyUpdatedAt" TIMESTAMP(3) NOT NULL,
    "publishedAt" TIMESTAMP(3),
    "syncedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CatalogueProduct_pkey" PRIMARY KEY ("shop","id")
);

-- CreateTable
CREATE TABLE "CatalogueAttribute" (
    "shop" TEXT NOT NULL,
    "productId" BIGINT NOT NULL,
    "dimension" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "source" TEXT NOT NULL,

    CONSTRAINT "CatalogueAttribute_pkey" PRIMARY KEY ("shop","productId","dimension","value")
);

-- CreateTable
CREATE TABLE "CatalogueSync" (
    "shop" TEXT NOT NULL,
    "running" BOOLEAN NOT NULL DEFAULT false,
    "startedAt" TIMESTAMP(3),
    "lastFullSyncAt" TIMESTAMP(3),
    "lastError" TEXT,
    "products" INTEGER NOT NULL DEFAULT 0,
    "removed" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "CatalogueSync_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "RecRequest" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "visitorId" TEXT,
    "sessionId" TEXT,
    "placement" TEXT NOT NULL,
    "contextProductId" BIGINT,
    "algorithm" TEXT NOT NULL,
    "personalShare" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RecRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RecItem" (
    "requestId" TEXT NOT NULL,
    "section" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "productId" BIGINT NOT NULL,
    "source" TEXT NOT NULL,
    "impressedAt" TIMESTAMP(3),
    "clickedAt" TIMESTAMP(3),

    CONSTRAINT "RecItem_pkey" PRIMARY KEY ("requestId","section","position")
);

-- CreateTable
CREATE TABLE "FirstVisitList" (
    "shop" TEXT NOT NULL,
    "heading" TEXT,
    "productIds" BIGINT[],
    "fill" BOOLEAN NOT NULL DEFAULT true,
    "loggedInHeading" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "FirstVisitList_pkey" PRIMARY KEY ("shop")
);

-- CreateTable
CREATE TABLE "DeletionLog" (
    "id" SERIAL NOT NULL,
    "shop" TEXT NOT NULL,
    "subjectType" TEXT NOT NULL,
    "subjectHash" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "visitors" INTEGER NOT NULL DEFAULT 0,
    "events" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeletionLog_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Visitor_shop_customerId_idx" ON "Visitor"("shop", "customerId");

-- CreateIndex
CREATE INDEX "Visitor_shop_lastSeenAt_idx" ON "Visitor"("shop", "lastSeenAt");

-- CreateIndex
CREATE INDEX "VisitorSession_shop_visitorId_startedAt_idx" ON "VisitorSession"("shop", "visitorId", "startedAt");

-- CreateIndex
CREATE INDEX "VisitorEvent_shop_visitorId_receivedAt_idx" ON "VisitorEvent"("shop", "visitorId", "receivedAt");

-- CreateIndex
CREATE INDEX "VisitorEvent_shop_name_receivedAt_idx" ON "VisitorEvent"("shop", "name", "receivedAt");

-- CreateIndex
CREATE INDEX "VisitorEvent_shop_productId_receivedAt_idx" ON "VisitorEvent"("shop", "productId", "receivedAt");

-- CreateIndex
CREATE INDEX "VisitorEvent_receivedAt_idx" ON "VisitorEvent"("receivedAt");

-- CreateIndex
CREATE INDEX "CatalogueProduct_shop_available_category_type_idx" ON "CatalogueProduct"("shop", "available", "category", "type");

-- CreateIndex
CREATE INDEX "CatalogueProduct_shop_vendor_idx" ON "CatalogueProduct"("shop", "vendor");

-- CreateIndex
CREATE INDEX "CatalogueProduct_shop_syncedAt_idx" ON "CatalogueProduct"("shop", "syncedAt");

-- CreateIndex
CREATE INDEX "CatalogueAttribute_shop_dimension_value_idx" ON "CatalogueAttribute"("shop", "dimension", "value");

-- CreateIndex
CREATE INDEX "RecRequest_shop_visitorId_createdAt_idx" ON "RecRequest"("shop", "visitorId", "createdAt");

-- CreateIndex
CREATE INDEX "RecRequest_createdAt_idx" ON "RecRequest"("createdAt");

-- CreateIndex
CREATE INDEX "RecItem_productId_idx" ON "RecItem"("productId");

-- CreateIndex
CREATE INDEX "DeletionLog_shop_createdAt_idx" ON "DeletionLog"("shop", "createdAt");

-- AddForeignKey
ALTER TABLE "VisitorSession" ADD CONSTRAINT "VisitorSession_shop_visitorId_fkey" FOREIGN KEY ("shop", "visitorId") REFERENCES "Visitor"("shop", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VisitorEvent" ADD CONSTRAINT "VisitorEvent_shop_visitorId_fkey" FOREIGN KEY ("shop", "visitorId") REFERENCES "Visitor"("shop", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VisitorEvent" ADD CONSTRAINT "VisitorEvent_shop_sessionId_fkey" FOREIGN KEY ("shop", "sessionId") REFERENCES "VisitorSession"("shop", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CatalogueAttribute" ADD CONSTRAINT "CatalogueAttribute_shop_productId_fkey" FOREIGN KEY ("shop", "productId") REFERENCES "CatalogueProduct"("shop", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RecItem" ADD CONSTRAINT "RecItem_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "RecRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

