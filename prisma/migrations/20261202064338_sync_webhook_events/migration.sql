-- CreateTable
CREATE TABLE "SyncWebhookEvent" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorDomain" TEXT NOT NULL,
    "topic" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SyncWebhookEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SyncWebhookEvent_shop_receivedAt_idx" ON "SyncWebhookEvent"("shop", "receivedAt");
