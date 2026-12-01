-- CreateEnum
CREATE TYPE "SyncAppStatus" AS ENUM ('configured', 'installed', 'needs_reinstall', 'uninstalled');

-- CreateTable
CREATE TABLE "VendorSyncApp" (
    "id" TEXT NOT NULL,
    "shop" TEXT NOT NULL,
    "vendorId" TEXT NOT NULL,
    "vendorDomain" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "clientSecretEnc" TEXT NOT NULL,
    "clientSecretHint" TEXT NOT NULL,
    "status" "SyncAppStatus" NOT NULL DEFAULT 'configured',
    "installedAt" TIMESTAMP(3),
    "uninstalledAt" TIMESTAMP(3),
    "accessTokenEnc" TEXT,
    "accessTokenExpiresAt" TIMESTAMP(3),
    "refreshTokenEnc" TEXT,
    "refreshTokenExpiresAt" TIMESTAMP(3),
    "grantedScopes" TEXT,
    "lastAuthError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VendorSyncApp_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SyncOAuthState" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "appId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SyncOAuthState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VendorSyncApp_vendorId_key" ON "VendorSyncApp"("vendorId");

-- CreateIndex
CREATE UNIQUE INDEX "VendorSyncApp_shop_vendorDomain_key" ON "VendorSyncApp"("shop", "vendorDomain");

-- CreateIndex
CREATE UNIQUE INDEX "SyncOAuthState_tokenHash_key" ON "SyncOAuthState"("tokenHash");

-- CreateIndex
CREATE INDEX "SyncOAuthState_appId_idx" ON "SyncOAuthState"("appId");

-- AddForeignKey
ALTER TABLE "VendorSyncApp" ADD CONSTRAINT "VendorSyncApp_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "Vendor"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SyncOAuthState" ADD CONSTRAINT "SyncOAuthState_appId_fkey" FOREIGN KEY ("appId") REFERENCES "VendorSyncApp"("id") ON DELETE CASCADE ON UPDATE CASCADE;
